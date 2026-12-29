import { createProjectMoves } from '../projectMoveCore.js';
import { createProjectPull } from '../projectPullCore.js';
import { createProjectPullReceiver } from '../projectPullReceiverCore.js';
import { createTaskSourceInspection } from '../sourceInspectionCore.js';
import { createPeerAttachmentStore } from '../../device-link/peerAttachmentStoreCore.js';
import { receiveProjectFile, releaseProjectFiles } from '../projectBatchCore.js';
import { createHash, randomUUID } from 'node:crypto';
import { buildPeerAttachmentRef, type MigrationFile } from '@cindy/device-link';
import {
  projectRoots,
  stageProject,
  offerProject,
  readProjectOffer,
  reconcileProject,
  verifyRestoredProject,
  type ProjectReceiver,
} from '../projectTransferCore.js';
import { writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as currentDb from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import {
  findPendingAgentHandoff,
  markLatestAgentHandoffConsumedWithPorts,
} from '../../localDb/agentHandoffPendingQueries.js';
import {
  MakerMemoryManager,
  USER_MEMORY_SCOPE_KEY,
  sanitizeClaudeProjectKey,
  type MakerMemoryManagerDeps,
} from '@cindy/maker-core';
import { expect, it, onTestFinished, vi } from 'vitest';
import { directory, fixture } from '../../session-share/__tests__/shareFixture.js';
import { inventoryWorktree } from '../../worktree/recoveryArchiveIO.js';
import { restoreLocalProject } from '../projectRestoreCore.js';

vi.mock('../../worktree/recoveryArchiveWorkerClient', async () => {
  const { executeRecoveryArchiveTask } = await import('../../worktree/recoveryArchiveTask');
  return { runRecoveryArchiveTask: executeRecoveryArchiveTask };
});
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (
    await exec('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: path.join(cwd, '.git', 'empty-config'),
        GIT_CONFIG_NOSYSTEM: '1',
      },
    })
  ).stdout;
const logger: MakerMemoryManagerDeps['logger'] = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child: () => logger,
};

async function machine() {
  const reindex = vi.fn<(id: string) => void>();
  const f = fixture(reindex);
  f.db.exec(`
    DELETE FROM messages;
    DELETE FROM sessions;
    CREATE TABLE bot_session_links(session_id TEXT);
    CREATE TABLE session_imports (session_id TEXT PRIMARY KEY, source TEXT, source_session_id TEXT,
      mode TEXT, status TEXT, imported_at INTEGER, updated_at INTEGER, UNIQUE(source, source_session_id));
  `);
  const root = await fs.realpath(f.root);
  const project = path.join(root, 'project');
  const memory = new MakerMemoryManager({
    basePath: root,
    sqliteFactory: (file) => new Database(file),
    logger,
    agents: {},
    initialEnabled: true,
  });
  onTestFinished(() => memory.dispose());
  const add = async (id: string, workingDir = project, status = 'active') => {
    const transcript = path.join(root, id + '.jsonl');
    await fs.writeFile(
      transcript,
      [
        JSON.stringify({ type: 'session', id, cwd: workingDir }),
        JSON.stringify({
          type: 'message',
          id: 'event-' + id,
          message: { role: 'user', content: 'remember-' + id },
        }),
      ].join('\n') + '\n',
    );
    f.db
      .prepare(
        `INSERT INTO sessions
      (id,title,working_dir,workspace_kind,model,effort,permission_mode,status,agent_kind,source,created_at,updated_at,sdk_session_id)
      VALUES (?,?,?,'project','example','high','ask',?,'pi','desktop',1,2,?)`,
      )
      .run(id, 'task-' + id, workingDir, status, transcript);
    for (const role of ['user', 'assistant']) {
      f.db
        .prepare(
          `INSERT INTO messages (id,client_id,session_id,role,content,created_at,agent_kind,agent_meta)
        VALUES (?,?,?,?,?,?,'pi',?)`,
        )
        .run(
          id + role,
          role,
          id,
          role,
          JSON.stringify(role + '-' + id),
          role === 'user' ? 10 : 20,
          JSON.stringify({ sdkSessionId: transcript }),
        );
    }
  };
  return { ...f, root, project, memory, add, reindex };
}

async function pair() {
  const source = await machine();
  const target = await machine();
  const scratchParent = directory();
  const from = source.project;
  const to = path.join(target.root, '新项目');
  const input = {
    from,
    to,
    scratchParent,
    sourceMemory: source.memory,
    targetMemory: target.memory,
    assertSourceCurrent: source.scope.assertStillValid,
    sessions: {
      async transcriptFile(side: 'source' | 'target', agent: string, sdk: string) {
        const root = side === 'source' ? source.root : target.root;
        const project = side === 'source' ? from : to;
        const file =
          agent === 'cc'
            ? path.join(root, 'projects', sanitizeClaudeProjectKey(project), sdk + '.jsonl')
            : agent === 'codex'
              ? path.join(root, 'codex-home', 'sessions', 'rollout-' + sdk + '.jsonl')
              : sdk;
        const resolved = await fs.realpath(file);
        if (!resolved.startsWith(root + path.sep)) throw new Error('Transcript outside fixture');
        return resolved;
      },
      sourceDb: source.scope.dbClient,
      exportSessionShare: source.exportSessionShare,
      importer: target.importer,
      scope: target.scope,
    },
  };
  const copy = () => restoreLocalProject(input);
  const tasks = () =>
    target.db
      .prepare('SELECT id,title,status,working_dir,sdk_session_id FROM sessions ORDER BY title')
      .all() as Array<{
      id: string;
      title: string;
      status: string;
      working_dir: string;
      sdk_session_id: string;
    }>;
  return { source, target, from, to, input, copy, tasks };
}

const note = {
  type: 'project' as const,
  name: 'cache',
  title: '缓存',
  description: '旧版缓存',
  body: 'fixturecache',
};

it('restores a blank project, survives a replay, then fills missing files, sessions and memory without duplicates', async () => {
  const { source, target, from, to, input, copy, tasks } = await pair();
  await git(from, 'init', '-b', 'main');
  await fs.writeFile(path.join(from, '.gitignore'), '.env\n');
  await fs.writeFile(path.join(from, 'app'), 'base');
  await git(from, 'add', '.');
  await git(
    from,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@localhost',
    'commit',
    '-m',
    'base',
  );
  await fs.writeFile(path.join(from, 'app'), 'staged');
  await git(from, 'add', 'app');
  await fs.writeFile(path.join(from, 'app'), 'working');
  await fs.writeFile(path.join(from, '.env'), 'EXAMPLE=sample', { mode: 0o600 });
  await fs.writeFile(path.join(from, 'local.bin'), Buffer.from([0, 255, 18]));
  await source.add('one');
  await source.add('two', from, 'archived');
  await source.add('unrelated', source.root);
  const memories = await source.memory.getStore(from);
  await memories.write(note);
  await (await source.memory.getStore(USER_MEMORY_SCOPE_KEY)).write({ ...note, name: 'private' });
  const original = await inventoryWorktree(from);
  const first = await copy();
  expect(first).toMatchObject({
    complete: true,
    sessions: { added: ['one', 'two'], verifiedMessages: 4 },
    memory: { added: ['project_cache.md'] },
    files: { repositoryMatches: true },
  });
  expect(await inventoryWorktree(to)).toEqual(original);
  expect(await git(to, 'diff')).toBe(await git(from, 'diff'));
  expect(await git(to, 'diff', '--cached')).toBe(await git(from, 'diff', '--cached'));
  const saved = tasks();
  expect(saved.map((row) => row.status)).toEqual(['active', 'archived']);
  for (const row of saved) {
    const id = row.title.slice(5);
    expect(row.working_dir).toBe(to);
    expect(path.dirname(await fs.realpath(row.sdk_session_id))).toBe(
      path.join(target.root, row.id),
    );
    expect(await fs.readFile(row.sdk_session_id, 'utf8')).toEqual(
      (await fs.readFile(path.join(source.root, id + '.jsonl'), 'utf8')).replace(
        JSON.stringify(from),
        JSON.stringify(to),
      ),
    );
    expect(
      target.db
        .prepare('SELECT content FROM messages WHERE session_id = ? ORDER BY created_at')
        .pluck()
        .all(row.id),
    ).toEqual([JSON.stringify('user-' + id), JSON.stringify('assistant-' + id)]);
  }
  const received = await target.memory.getStore(to);
  expect(await received.search(note.body)).toHaveLength(1);
  expect(await received.list()).toHaveLength(1);
  expect(await (await target.memory.getStore(USER_MEMORY_SCOPE_KEY)).list()).toHaveLength(0);
  expect(await copy()).toMatchObject({
    complete: true,
    files: { added: [] },
    sessions: { added: [], identical: ['one', 'two'] },
    memory: { added: [], identical: ['project_cache.md'] },
  });
  expect(tasks()).toEqual(saved);
  await fs.unlink(path.join(to, '.env'));
  await fs.writeFile(path.join(to, 'my-notes'), 'keep');
  await fs.mkdir(path.join(from, 'lib'));
  await fs.writeFile(path.join(from, 'lib', 'new'), 'new');
  await source.add('three');
  await memories.write({ ...note, name: 'new', body: 'newfixture' });
  const delta = await copy();
  expect(delta).toMatchObject({
    complete: true,
    files: { added: ['.env', 'lib', 'lib/new'], targetOnly: ['my-notes'] },
    memory: { added: ['project_new.md'] },
    sessions: { added: ['three'], verifiedMessages: 6 },
  });
  expect(await fs.readFile(path.join(to, 'my-notes'), 'utf8')).toBe('keep');
  expect(await received.search('newfixture')).toHaveLength(1);
  expect(await received.list()).toHaveLength(2);
  expect(tasks()).toHaveLength(3);
  expect(target.db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(6);
  expect(await fs.readdir(input.scratchParent)).toHaveLength(0);
  expect(await fs.readFile(path.join(from, 'app'), 'utf8')).toBe('working');
}, 30_000);

it('reports conflicting data and only fills safe gaps on a partially migrated device', async () => {
  const { source, target, from, to, copy, tasks } = await pair();
  await fs.writeFile(path.join(from, 'app'), 'original');
  await source.add('one');
  await (await source.memory.getStore(from)).write(note);
  expect((await copy()).complete).toBe(true);
  await fs.writeFile(path.join(to, 'app'), 'edited');
  await fs.writeFile(path.join(from, 'new-file'), 'new');
  await source.add('two');
  const local = await target.memory.getStore(to);
  await local.write({ ...note, mode: 'update', body: 'edited' });
  target.db.prepare("UPDATE messages SET content = ? WHERE role = 'user'").run('"edited"');
  const report = await copy();
  expect(report).toMatchObject({
    complete: false,
    files: { conflicts: ['app'], added: ['new-file'] },
    memory: { conflicts: ['project_cache.md'] },
    sessions: { conflicts: ['one'], added: ['two'] },
  });
  expect(await fs.readFile(path.join(to, 'app'), 'utf8')).toBe('edited');
  expect((await local.read('project_cache.md')).body).toBe('edited');
  expect(tasks()).toHaveLength(2);
  expect(
    target.db.prepare('SELECT count(*) FROM messages WHERE content = ?').pluck().get('"edited"'),
  ).toBe(1);
});

it('refuses an overlapping destination and a revoked scope', async () => {
  const { input, source, from, to, copy } = await pair();
  await expect(restoreLocalProject({ ...input, to: path.join(from, 'child') })).rejects.toThrow(
    'MIGRATION_OVERLAPPING',
  );
  source.change('owner');
  await expect(copy()).rejects.toThrow('retired');
  await expect(fs.stat(to)).rejects.toMatchObject({ code: 'ENOENT' });
});

async function extend(source: Awaited<ReturnType<typeof machine>>) {
  const transcript = path.join(source.root, 'one.jsonl');
  await fs.appendFile(
    transcript,
    JSON.stringify({ type: 'message', id: 'next', message: { role: 'user', content: 'next' } }) +
      '\n',
  );
  source.db
    .prepare(
      `INSERT INTO messages (id,client_id,session_id,role,content,created_at,agent_kind,agent_meta)
    VALUES ('next','next','one','user','"next"',30,'pi',?)`,
    )
    .run(JSON.stringify({ sdkSessionId: transcript }));
}

it('extends one shared Pi session in place only for a verified message and transcript prefix', async () => {
  const { source, target, tasks, copy, from, to } = await pair();
  await source.add('one');
  expect((await copy()).complete).toBe(true);
  const [before] = tasks();
  const ids = target.db.prepare('SELECT id FROM messages ORDER BY created_at').pluck().all();
  await extend(source);
  expect(await copy()).toMatchObject({
    complete: true,
    sessions: { added: [], extended: ['one'], verifiedMessages: 3 },
  });
  expect(tasks()).toHaveLength(1);
  const [after] = tasks();
  expect(after.id).toBe(before.id);
  expect(target.reindex.mock.calls).toEqual([[after.id], [after.id]]);
  expect(after.sdk_session_id).not.toBe(before.sdk_session_id);
  expect(await fs.readFile(after.sdk_session_id, 'utf8')).toEqual(
    (await fs.readFile(path.join(source.root, 'one.jsonl'), 'utf8')).replace(
      JSON.stringify(from),
      JSON.stringify(to),
    ),
  );
  expect(
    target.db.prepare('SELECT id FROM messages ORDER BY created_at').pluck().all().slice(0, 2),
  ).toEqual(ids);
  expect(await copy()).toMatchObject({
    complete: true,
    sessions: { added: [], extended: [], identical: ['one'], verifiedMessages: 3 },
  });
});

it('keeps the previous transcript and rolls back a partial metadata update when local history changes during import', async () => {
  const { source, target, tasks, copy } = await pair();
  await source.add('one');
  await copy();
  const before = tasks();
  const meta = target.db
    .prepare('SELECT agent_meta FROM messages ORDER BY created_at')
    .pluck()
    .all();
  await extend(source);
  target.state.preSend = () => {
    target.db.prepare("UPDATE messages SET content = ? WHERE role = 'assistant'").run('"local"');
  };
  expect(await copy()).toMatchObject({ complete: false, sessions: { conflicts: ['one'] } });
  expect(tasks()).toEqual(before);
  expect(
    target.db.prepare('SELECT agent_meta FROM messages ORDER BY created_at').pluck().all(),
  ).toEqual(meta);
  expect(
    target.db.prepare('SELECT content FROM messages ORDER BY created_at').pluck().all(),
  ).toEqual(['"user-one"', '"local"']);
});

async function addClaude(source: Awaited<ReturnType<typeof machine>>, from: string) {
  await source.add('claude');
  const sdk = '108e7002-6d5e-4871-a05c-93877e366ac2';
  const project = path.join(source.root, 'projects', sanitizeClaudeProjectKey(from));
  await fs.mkdir(project, { recursive: true });
  const line = {
    type: 'assistant',
    sessionId: sdk,
    message: { role: 'assistant', content: 'test context' },
  };
  await fs.writeFile(path.join(project, sdk + '.jsonl'), JSON.stringify(line) + '\n');
  source.db.prepare("UPDATE sessions SET agent_kind='cc',sdk_session_id=?").run(sdk);
  source.db
    .prepare("UPDATE messages SET agent_kind='cc',agent_meta=?")
    .run(JSON.stringify({ sdkSessionId: sdk }));
  return { sdk, line };
}

it('restores Claude native history with a remapped session id under the destination project', async () => {
  const { source, target, from, to, copy, tasks, input } = await pair();
  const { sdk, line } = await addClaude(source, from);
  expect(await copy()).toMatchObject({
    complete: true,
    sessions: { verifiedMessages: 2, added: ['claude'] },
  });
  const [task] = tasks();
  expect(task.working_dir).toBe(to);
  expect(task.sdk_session_id).not.toBe(sdk);
  const file = await input.sessions.transcriptFile('target', 'cc', task.sdk_session_id);
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
    ...line,
    sessionId: task.sdk_session_id,
  });
  expect(target.db.prepare('SELECT DISTINCT agent_meta FROM messages').pluck().all()).toEqual([
    JSON.stringify({ sdkSessionId: task.sdk_session_id }),
  ]);
  expect(await copy()).toMatchObject({ complete: true, sessions: { identical: ['claude'] } });
});

it('reports missing native context and bound sessions without claiming success or copying unrelated tasks', async () => {
  const { source, copy, tasks } = await pair();
  await source.add('missing');
  await fs.unlink(path.join(source.root, 'missing.jsonl'));
  await source.add('bound');
  source.db.prepare('INSERT INTO bot_session_links VALUES (?)').run('bound');
  await source.add('normal');
  expect(await copy()).toMatchObject({
    complete: false,
    sessions: { added: ['normal'], incomplete: ['missing'], unsupported: ['bound'] },
  });
  expect(tasks()).toHaveLength(1);
});

it('restores Codex rollout, thread database and linked tool rows under the same new thread id', async () => {
  const { source, target, from, to, copy, tasks, input } = await pair();
  async function threadDb(root: string) {
    const home = path.join(root, 'codex-home');
    await fs.mkdir(path.join(home, 'sessions'), { recursive: true });
    const db = new Database(path.join(home, 'state_1.sqlite'));
    onTestFinished(() => {
      db.close();
    });
    db.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, source TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE thread_dynamic_tools (thread_id TEXT, tool_name TEXT);
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
    `);
    return db;
  }
  const original = await threadDb(source.root);
  const restored = await threadDb(target.root);
  const sdk = '019dcd5a-6e54-7960-95e0-aa68117a28f1';
  const file = path.join(source.root, 'codex-home', 'sessions', 'rollout-' + sdk + '.jsonl');
  const line = { type: 'session_meta', payload: { id: sdk } };
  await fs.writeFile(
    file,
    JSON.stringify(line) +
      '\n' +
      JSON.stringify({ type: 'event_msg', payload: { message: 'test' } }) +
      '\n',
  );
  original
    .prepare("INSERT INTO threads VALUES (?,?,?,'desktop','2026-01-01','2026-01-02')")
    .run(sdk, from, file);
  original.prepare("INSERT INTO thread_dynamic_tools VALUES (?,'test')").run(sdk);
  await source.add('codex');
  source.db.prepare("UPDATE sessions SET agent_kind='codex',sdk_session_id=?").run(sdk);
  source.db
    .prepare("UPDATE messages SET agent_kind='codex',agent_meta=?")
    .run(JSON.stringify({ sdkSessionId: sdk }));
  expect(await copy()).toMatchObject({
    complete: true,
    sessions: { added: ['codex'], verifiedMessages: 2 },
  });
  const [task] = tasks();
  expect(task.sdk_session_id).not.toBe(sdk);
  const copied = await input.sessions.transcriptFile('target', 'codex', task.sdk_session_id);
  expect(JSON.parse((await fs.readFile(copied, 'utf8')).split('\n')[0]).payload.id).toBe(
    task.sdk_session_id,
  );
  const state = restored.prepare('SELECT id, cwd, rollout_path FROM threads').get() as {
    rollout_path: string;
  };
  expect(state).toMatchObject({ id: task.sdk_session_id, cwd: to });
  expect(await fs.realpath(state.rollout_path)).toBe(copied);
  expect(restored.prepare('SELECT * FROM thread_dynamic_tools').all()).toEqual([
    { thread_id: task.sdk_session_id, tool_name: 'test' },
  ]);
  expect(await copy()).toMatchObject({ complete: true, sessions: { identical: ['codex'] } });
  expect(restored.prepare('SELECT count(*) FROM threads').pluck().get()).toBe(1);
});

it('recovers an interrupted batch using the same target ids without double imports', async () => {
  const { source, target, to, input, tasks, copy } = await pair();
  await source.add('first');
  await source.add('second');
  await (await source.memory.getStore(source.project)).write(note);
  await fs.writeFile(path.join(source.project, 'draft'), 'keep');
  target.state.preSend = () => {
    if (target.state.sent === 1) throw new Error('simulated interruption');
  };
  await expect(copy()).rejects.toThrow();
  expect(tasks()).toHaveLength(1);
  expect(await fs.readdir(input.scratchParent)).toHaveLength(0);
  target.state.preSend = () => {};
  expect(await copy()).toMatchObject({
    complete: true,
    sessions: { identical: ['first'], added: ['second'] },
    memory: { identical: ['project_cache.md'] },
    files: { identical: ['draft'] },
  });
  expect(tasks()).toHaveLength(2);
  expect(await (await target.memory.getStore(to)).list()).toHaveLength(1);
});

it('does not attach history to a different repository and detects late changes to source files', async () => {
  const { source, target, from, to, copy, tasks } = await pair();
  await fs.mkdir(to);
  await fs.writeFile(path.join(from, 'app'), 'v1');
  await source.add('one');
  await git(to, 'init', '-b', 'main');
  await git(
    to,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@localhost',
    'commit',
    '--allow-empty',
    '-m',
    'other',
  );
  await fs.writeFile(path.join(to, 'keep'), 'mine');
  expect(await copy()).toMatchObject({
    complete: false,
    sessions: null,
    memory: null,
    files: { repositoryMatches: false },
  });
  expect(tasks()).toHaveLength(0);
  expect(await fs.readdir(to)).toEqual(['.git', 'keep']);
  await fs.rename(to, path.join(target.root, 'other'));
  target.state.preSend = () => writeFileSync(path.join(from, 'app'), 'v2');
  expect(await copy()).toMatchObject({ complete: false, files: { sourceChanged: true } });
  expect(await fs.readFile(path.join(to, 'app'), 'utf8')).toBe('v1');
});

it('recognizes a manual copy by content under another task id and leaves local-only data in place', async () => {
  const { source, target, from, to, copy, tasks } = await pair();
  await fs.mkdir(to);
  await source.add('one');
  await target.add('one', to);
  const transcript = path.join(target.root, 'one.jsonl');
  await fs.copyFile(path.join(source.root, 'one.jsonl'), transcript);
  target.db.exec(`
    INSERT INTO sessions (id, title, working_dir, workspace_kind, model, status, agent_kind, source, sdk_session_id)
    SELECT 'manual',title,working_dir,workspace_kind,model,status,agent_kind,source,sdk_session_id FROM sessions;
    UPDATE messages SET session_id = 'manual';
    DELETE FROM sessions WHERE id = 'one';
  `);
  await target.add('local', to);
  await fs.writeFile(path.join(from, 'same'), 'data');
  await fs.writeFile(path.join(to, 'same'), 'data');
  await fs.writeFile(path.join(from, 'missing'), 'fill');
  await (await target.memory.getStore(to)).write(note);
  expect(await copy()).toMatchObject({
    complete: true,
    sessions: { added: [], identical: ['one'], targetOnly: ['local'] },
    memory: { targetOnly: ['project_cache.md'] },
    files: { identical: ['same'], added: ['missing'] },
  });
  expect(tasks().map((task) => task.id)).toEqual(['local', 'manual']);
  await fs.unlink(transcript);
  expect(await copy()).toMatchObject({ complete: false, sessions: { incomplete: ['one'] } });
  expect(tasks()).toHaveLength(2);
});

it('fails closed when a project note cannot be read instead of reporting a complete copy', async () => {
  const { source, from, copy } = await pair();
  const store = await source.memory.getStore(from);
  await store.write(note);
  const entries = await fs.readdir(path.join(source.root, 'maker-memory'), { recursive: true });
  const filename = entries.find((entry) => entry.endsWith('project_cache.md'));
  expect(filename).toBeDefined();
  await fs.writeFile(path.join(source.root, 'maker-memory', filename!), 'invalid');
  await expect(copy()).rejects.toThrow();
});

async function directPair(realInbox = false, projectHistory = true, pull?: 'clean' | 'corrupt', projectReplay = false) {
  const pairData = await pair();
  const { source, target, input, from, to } = pairData;
  target.db.exec('ALTER TABLE sessions ADD COLUMN project_dir TEXT');
  source.db.exec(`
    ALTER TABLE sessions ADD COLUMN project_dir TEXT;
    ALTER TABLE sessions ADD COLUMN orca_remote_lead TEXT;
    CREATE TABLE orca_worker_creation_reservations(team_id TEXT,expires_at INTEGER);
    CREATE TABLE agent_input_queue_snapshots(session_id TEXT,payload TEXT);
  `);
  const inspect = createTaskSourceInspection(
    () => {},
    async (id) =>
      (await source.scope.dbClient.queryOne<{ id: string }>(
        'SELECT id FROM orca_teams WHERE lead_session_id=?',
        [id],
      )) ?? null,
  );
  for (const machine of [source, target])
    machine.db.exec(`
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY,lead_session_id TEXT,status TEXT,completed_at INTEGER,created_at INTEGER,updated_at INTEGER);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY,team_id TEXT,session_id TEXT,status TEXT,label TEXT,worktree_branch TEXT,
      role TEXT,focused INTEGER,idle_since INTEGER,created_at INTEGER,updated_at INTEGER);`);
  const inboxDir = path.join(target.root, 'inbox');
  const store = createPeerAttachmentStore(() => ({ root: inboxDir, current: () => true }));
  const inbox = { take: store.takePeerAttachment, discard: store.discardPeerAttachment };
  const take = (device: string) => receiveProjectFile(inbox, device, target.scope.assertStillValid);
  const files = new Map<string, Buffer>();
  const send = async (file: string) => {
    const bytes = await fs.readFile(file);
    const meta: { ticket: string; sha256: string; size: number } = {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      ticket: randomUUID(),
    };
    if (realInbox) {
      const { ticket } = (await store.handlePeerAttachment('source', { op: 'begin', ...meta })) as {
        ticket: string;
      };
      await store.handlePeerAttachment('source', { op: 'write', ticket, data: bytes, offset: 0 });
      await store.handlePeerAttachment('source', { op: 'finish', ticket });
      meta.ticket = ticket;
    }
    const ref = buildPeerAttachmentRef(meta);
    files.set(ref, bytes);
    return { ...meta, ref };
  };
  const receive = async (file: MigrationFile, dest: string) => {
    if (realInbox) return take('source')(file, dest);
    if (!('ref' in file)) throw Error('unexpected split');
    const bytes = files.get(file.ref);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256)
      throw Error('integrity');
    await fs.writeFile(dest, bytes, { flag: 'wx' });
  };
  const receiver: ProjectReceiver = {
    exportShare: target.exportSessionShare,
    db: target.scope.dbClient,
    memory: target.memory,
    check: target.scope.assertStillValid,
    scope: target.scope,
    busy: () => false,
    models: async () => ({ pi: { model: 'example', permissionMode: 'ask' } }),
    register: vi.fn(async () => {}),
    notify: vi.fn(),
    receive,
    importer: target.importer,
  };
  const prepare = async () => {
    const scratch = await fs.mkdtemp(path.join(input.scratchParent, 'transport-'));
    const snapshot = pull ? createProjectPull(scratch) : undefined;
    const file = await offerProject(await projectRoots(from), scratch, {
      projectHistory, projectReplay,
      db: source.scope.dbClient,
      memory: source.memory,
      check: source.scope.assertStillValid,
      send: snapshot ? file => snapshot.register(file, source.scope.assertStillValid) : send,
      exportShare: source.exportSessionShare,
      group: (id) =>
        inspect(
          { db: source.scope.dbClient, assertCurrent: source.scope.assertStillValid },
          id,
          { projectHistory, projectReplay },
        ),
    });
    const directory = await fs.mkdtemp(path.join(scratch, 'target-'));
    const bundle = snapshot ? (await createProjectPullReceiver()({
      owner: target, token: snapshot.token, device: 'source', source: from, file, directory, inbox,
      pull: { store: store.handlePeerAttachment, path: () => 'relay', access: () => 'generation' },
      take: receive, check: receiver.check, current: () => true,
      read: async (ticket, offset) => {
        const block = await snapshot.block(ticket, offset, source.scope.assertStillValid);
        if (pull === 'corrupt') {
          const data = Buffer.from(block.data, 'base64');
          data[0] ^= 1;
          block.data = data.toString('base64');
        }
        return block;
      },
    })).bundle : await readProjectOffer(from, file, directory, receive);
    const preview = () => reconcileProject(bundle, to, receiver);
    const apply = (resolution: 'keep' | 'separate' | 'merge' = 'keep') =>
      reconcileProject(bundle, to, receiver, { scratch, resolution });
    const audited = async () => {
      const pins = new Map<string, string>();
      const report = await reconcileProject(bundle, to, receiver, { scratch, resolution: 'keep' }, pins);
      const verify = () => verifyRestoredProject(bundle, report, receiver, pins, scratch);
      return { report, verify };
    };
    return { bundle, preview, apply, audited, file, scratch };
  };
  return { ...pairData, prepare, receiver, files, take, inbox, inboxDir };
}

it.each([
  ['acp', 'elsewhere'],
  ['pi', 'share:demo'],
  ['cc', 'elsewhere'],
  ['codex', 'elsewhere'],
  ['acp', null],
] as const)('copies %s history from %s without carrying over a runtime, route or permissions', async (kind, device) => {
  const { source, target, prepare, receiver, tasks } = await directPair(false, true, undefined, true);
  await source.add('previous', source.project, 'archived');
  source.db.prepare(`UPDATE sessions SET agent_kind=?,agent_device_id=?,sdk_session_id='inaccessible-remote-id',
    provider_id='source-only-route',model='Gemini Neon',permission_mode='full' WHERE id='previous'`).run(kind, device);
  source.db.prepare(`INSERT INTO messages (id,client_id,session_id,role,content,created_at,agent_kind,agent_meta)
    VALUES ('switch','switch','previous','agent_switch',?,15,?,?)`).run(
    JSON.stringify({ fromSdkSessionId: 'inaccessible-remote-id', toSdkSessionId: 'other', fromAgentDeviceId: 'elsewhere', model: 'before' }),
    kind, JSON.stringify({ sdkSessionId: 'inaccessible-remote-id', nativeForkAnchor: { sdkSessionId: 'other' } }),
  );
  receiver.models = vi.fn(async () => ({}));
  const plan = await prepare();
  const preview = await plan.preview();
  expect(preview).toMatchObject({ sessions: 1, omitted: {}, sessionContext: {
    native: 0, replay: 1, remote: device ? 1 : 0, messages: 3, mediaReferences: 0, models: ['Gemini Neon'],
  } });
  const { report, verify } = await plan.audited();
  expect(report).toMatchObject({ complete: true, restored: 1 });
  expect(await verify()).toBe(true);
  expect(receiver.models).not.toHaveBeenCalled();
  expect(target.db.prepare('SELECT agent_kind,agent_device_id,sdk_session_id,provider_id,model,permission_mode,status FROM sessions').get())
    .toEqual({ agent_kind: kind, agent_device_id: null, sdk_session_id: null, provider_id: null, model: '', permission_mode: kind === 'cc' ? 'default' : 'ask', status: 'archived' });
  const records = target.db.prepare('SELECT role,content,agent_meta FROM messages ORDER BY created_at').all() as { role: string; content: string }[];
  expect(records.map(row => row.role)).toEqual(['user','agent_switch','assistant','context_rebuild']);
  expect(JSON.stringify(records)).not.toMatch(/inaccessible-remote-id|source-only-route|elsewhere|nativeForkAnchor/);
  expect(JSON.parse(records[3].content)).toMatchObject({
    consumed: false, sourceModel: 'Gemini Neon', sourceProviderId: null, handoff: expect.stringContaining('user-previous'),
  });
  expect((await (await prepare()).apply())).toMatchObject({ complete: true, unchanged: 1, restored: 0 });
  expect(tasks()).toHaveLength(1);
  target.db.exec("DELETE FROM messages WHERE role='context_rebuild'");
  expect(await verify()).toBe(false);
  expect(report.complete).toBe(false);
});

it('keeps a resumed remote conversation on repeat migration and does not replay its superseded handoff', async () => {
  const { source, target, prepare, tasks } = await directPair(false, true, undefined, true);
  await source.add('shared');
  source.db.exec("UPDATE sessions SET agent_kind='acp',agent_device_id='peer',model='example' WHERE id='shared'");
  const { report, verify } = await (await prepare()).audited();
  expect(report).toMatchObject({ restored: 1, sessionContext: { replay: 1, remote: 1 } });
  expect(await verify()).toBe(true);
  const [{ id }] = tasks();
  const db = target.db;
  const current = vi.spyOn(currentDb, 'getDbClient').mockReturnValue({
    ...target.scope.dbClient, drizzle: drizzle(db, { schema }),
  });
  onTestFinished(() => { current.mockRestore(); });
  expect(await findPendingAgentHandoff(id)).toContain('user-shared');
  const at = db.prepare('SELECT max(created_at) FROM messages WHERE session_id=?').pluck().get(id) as number;
  db.prepare("UPDATE sessions SET agent_device_id='new-peer',model='example' WHERE id=?").run(id);
  const append = db.prepare(`INSERT INTO messages (id,client_id,session_id,role,content,created_at,agent_kind)
    VALUES (?, ?, ?, ?, ?, ?, 'acp')`);
  append.run('switch', 'switch', id, 'agent_switch', JSON.stringify({ handoff: 'next', consumed: false }), at + 1);
  append.run('question', 'question', id, 'user', 'continue', at + 2);
  expect(await findPendingAgentHandoff(id)).toBe('next');
  await markLatestAgentHandoffConsumedWithPorts({
    captureOwnerBroadcastScope: () => null,
    async updateAgentSwitchBoundaryContent(sessionId, clientId, content) {
      return db.prepare('UPDATE messages SET content=? WHERE session_id=? AND client_id=?')
        .run(JSON.stringify(content), sessionId, clientId);
    },
  }, id);
  append.run('reply', 'reply', id, 'assistant', 'answer', at + 3);
  const history = () => db.prepare('SELECT role,content FROM messages WHERE session_id=? ORDER BY created_at').all(id);
  const before = history();
  expect(await findPendingAgentHandoff(id)).toBeNull();
  const next = await prepare();
  expect(await next.preview()).toMatchObject({ conflicts: ['shared'] });
  expect(await next.apply()).toMatchObject({ complete: false, conflicts: ['shared'], restored: 0 });
  expect(tasks().map(row => row.id)).toEqual([id]);
  expect(history()).toEqual(before);
  expect(await findPendingAgentHandoff(id)).toBeNull();
});

it('reports an unusable remote history before import instead of creating a session without a handoff', async () => {
  const { source, prepare, tasks } = await directPair(false, true, undefined, true);
  await source.add('previous', source.project, 'archived');
  source.db.exec(`UPDATE sessions SET agent_device_id='elsewhere' WHERE id='previous';
    UPDATE messages SET role='error' WHERE session_id='previous'`);
  const plan = await prepare();
  const preview = await plan.preview();
  expect(preview).toMatchObject({ sessions: 1, omitted: { exportFailed: 1 }, restored: 0 });
  expect(await plan.apply()).toMatchObject({ complete: false, restored: 0 });
  expect(tasks()).toHaveLength(0);
});

it('audits a mixed team across compression, large tool rows, model switches, rewinds and managed images', async () => {
  const { source, target, tasks, prepare } = await directPair(true, true, 'clean', true);
  const ids = ['lead','review','build','test','docs'];
  for (const id of ids) await source.add(id, source.project, id === 'docs' ? 'archived' : 'active');
  source.db.exec(`UPDATE sessions SET orca_role=CASE WHEN id='lead' THEN 'lead' ELSE 'worker' END;
    UPDATE sessions SET agent_device_id='qa-remote',agent_kind='acp',model='Gemini Neon' WHERE id='lead';
    UPDATE sessions SET agent_device_id='share:example',agent_kind='pi' WHERE id='test';
    UPDATE sessions SET agent_kind='acp' WHERE id='docs';
    INSERT INTO orca_teams VALUES('team','lead','active',NULL,1,1)`);
  const attach = source.db.prepare("INSERT INTO orca_workers VALUES(?, 'team', ?, 'idle', ?, NULL, 'developer', 0, NULL, ?, 1)");
  ids.slice(1).forEach((id,i) => attach.run(id, id, id, i + 1));
  const add = source.db.prepare(`INSERT INTO messages
    (id,client_id,session_id,role,content,created_at,tool_use_id,agent_kind,rewind_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const roles = ['user', 'tool_use', 'tool_result', 'assistant', 'agent_switch', 'context_rebuild'];
  const huge = 'x'.repeat(1024 * 1024);
  const image = Buffer.from('mixed-team-fixture');
  const hash = createHash('sha256').update(image).digest('hex');
  const relative = path.join('cindy-media','blobs',hash.slice(0,2),hash+'.png');
  await fs.mkdir(path.dirname(path.join(source.root,relative)), { recursive: true });
  await fs.writeFile(path.join(source.root, relative), image);
  source.db.transaction(() => {
    for (const id of ids) {
      for (let i = 0; i < 1200; i++) {
        const role = roles[i % roles.length];
        const key = id + '-' + i;
        const data = i === 2 ? huge : i === 0 ? [{ type: 'image', url: 'cindy-media://blobs/'+hash+'.png' }]
          : role === 'agent_switch' ? { fromSdkSessionId: 'old', toModel: 'v' + i }
          : role === 'context_rebuild' ? { consumed: true, summary: key } : key;
        add.run(key, key, id, role, JSON.stringify(data), 100 + i,
          role.startsWith('tool_') ? 'tool-' + Math.floor(i/6) : null, ['pi','acp','cc','codex'][Math.floor(i/6)%4],
          i === 90 ? 191 : null);
      }
    }
  })();
  source.db.prepare("UPDATE messages SET agent_meta=? WHERE client_id IN ('lead-6','build-6')").run(
    JSON.stringify({ uuid: 'msg', autoReviewUserText: 'local-only', delivery: 'queue', executionModel: { model: 'test' } }),
  );
  const plan = await prepare();
  expect(await plan.preview()).toMatchObject({ sessions: 1, workers: 4, omitted: {},
    sessionContext: { native: 2, replay: 3, remote: 2, messages: 6010, mediaReferences: 5 } });
  const { report, verify } = await plan.audited();
  expect(report).toMatchObject({ complete: true, restored: 1, matchedWorkers: 4 });
  expect(await verify()).toBe(true);
  expect(tasks()).toHaveLength(5);
  expect(tasks().filter(t => t.status === 'archived')).toHaveLength(1);
  const userMeta = target.db.prepare("SELECT agent_meta FROM messages WHERE client_id IN ('lead-6','build-6')").pluck().all();
  expect(userMeta).toHaveLength(2);
  for (const value of userMeta) {
    expect(JSON.parse(String(value))).toEqual({ uuid: 'msg', delivery: 'queue', executionModel: { model: 'test' } });
  }
  expect(target.db.prepare("SELECT count(*) FROM messages WHERE role='tool_result'").pluck().get()).toBe(1000);
  expect(target.db.prepare("SELECT count(*) FROM messages WHERE role='context_rebuild'").pluck().get()).toBe(1003);
  expect(target.db.prepare("SELECT count(*) FROM messages WHERE content=?").pluck().get(JSON.stringify(huge))).toBe(5);
  expect(await fs.readFile(path.join(target.root,relative))).toEqual(image);
  expect(await (await prepare()).apply()).toMatchObject({ complete: true, unchanged: 1, restored: 0 });
  target.db.prepare("UPDATE messages SET content='different' WHERE client_id='build-2'").run();
  expect(await verify()).toBe(false);
  expect(report).toMatchObject({ verification: 'changed', checkedSessions: 0 });
});

it('keeps SSH workspaces and missing native data out of a negotiated history copy', async () => {
  const { source, tasks, prepare } = await directPair(false, true, undefined, true);
  for (const id of ['ssh','missing','local']) await source.add(id);
  source.db.exec(`UPDATE sessions SET remote_host_id='ssh',agent_device_id='model' WHERE id='ssh';
    UPDATE sessions SET sdk_session_id=NULL WHERE id='missing'`);
  const { report } = await (await prepare()).audited();
  expect(report).toMatchObject({ complete: false, restored: 1, omitted: { remote: 1, exportFailed: 1 } });
  expect(tasks().map(t => t.title)).toEqual(['task-local']);
});

it('previews a direct copy into a blank destination and verifies replay, local changes and incremental recovery', async () => {
  const { source, from, to, prepare, tasks, target } = await directPair();
  await source.add('first');
  await fs.writeFile(path.join(from, 'app'), 'first');
  const memory = await source.memory.getStore(from);
  await memory.write(note);
  const plan = await prepare();
  expect(await plan.preview()).toMatchObject({
    missing: 1,
    sessions: 1,
    memory: 1,
    complete: false,
  });
  await expect(fs.stat(to)).rejects.toMatchObject({ code: 'ENOENT' });
  const { report, verify } = await plan.audited();
  expect(report).toMatchObject({ complete: true, restored: 1 });
  expect(await verify()).toBe(true);
  expect(report).toMatchObject({
    verification: 'verified', checkedEntries: 1, checkedSessions: 1,
    matchedNotes: 1, matchedWorkers: 0, complete: true,
  });
  expect((await (await target.memory.getStore(to)).list())[0].body).toBe(note.body);
  expect(await (await prepare()).apply()).toMatchObject({
    complete: true,
    unchanged: 1,
    restored: 0,
  });
  expect(tasks()).toHaveLength(1);
  await fs.writeFile(path.join(to, 'app'), 'local');
  await fs.writeFile(path.join(from, 'new'), 'added');
  await source.add('second');
  const next = await prepare();
  expect(await next.preview()).toMatchObject({ conflicts: ['app'], missing: 1 });
  expect(await next.apply()).toMatchObject({
    complete: false,
    conflicts: ['app'],
    restored: 1,
    unchanged: 1,
  });
  expect(await fs.readFile(path.join(to, 'app'), 'utf8')).toBe('local');
  expect(await fs.readFile(path.join(to, 'new'), 'utf8')).toBe('added');
  expect(tasks()).toHaveLength(2);
});

it('does not count a Claude task as verified if only the database history survived', async () => {
  const { source, from, input, tasks, prepare, receiver } = await directPair();
  await addClaude(source, from);
  receiver.models = async () => ({ cc: { model: 'example', permissionMode: 'default' } });
  expect(await (await prepare()).apply()).toMatchObject({ complete: true, restored: 1 });
  expect(await (await prepare()).apply()).toMatchObject({ complete: true, unchanged: 1 });
  await fs.unlink(await input.sessions.transcriptFile('target', 'cc', tasks()[0].sdk_session_id));
  expect(await (await prepare()).apply()).toMatchObject({
    complete: false,
    unchanged: 0,
    skipped: ['claude'],
  });
  expect(tasks()).toHaveLength(1);
});

it.each(['session', 'memory', 'tag'])(
  'rejects a changed %s inventory before sending any project data',
  async (change) => {
    const { source, prepare, from, files } = await directPair();
    if (change === 'tag') {
      await git(from, 'init', '-b', 'main');
      await git(
        from,
        '-c',
        'user.email=test@localhost',
        '-c',
        'user.name=test',
        'commit',
        '--allow-empty',
        '-m',
        'base',
      );
    }
    await source.add('first');
    const exportShare = source.exportSessionShare;
    source.exportSessionShare = async (...args) => {
      const result = await exportShare(...args);
      if (change === 'session') await source.add('second');
      else if (change === 'tag') await git(from, 'tag', 'late');
      else await (await source.memory.getStore(from)).write(note);
      return result;
    };
    await expect(prepare()).rejects.toThrow(
      change === 'session' ? 'MIGRATION_SESSION_CHANGED' : 'MIGRATION_WORKSPACE_CHANGED',
    );
    expect(files.size).toBe(0);
  },
);

it('copies local channel, scheduled, plugin and companion history without reactivating bindings', async () => {
  const { source, target, prepare, tasks, to, from } = await directPair();
  const ids = ['feishu', 'plugin', 'plugin-page', 'scheduler', 'linked', 'bot', 'telegram'];
  for (const id of ids) await source.add(id, from, id === 'scheduler' ? 'archived' : 'active');
  source.db.exec(`
    UPDATE sessions SET source=id WHERE id!='linked';
    INSERT INTO bot_session_links VALUES ('linked'),('bot');
  `);
  const plan = await prepare();
  expect(await plan.preview()).toMatchObject({ sessions: ids.length, omitted: {}, skipped: [] });
  expect(await plan.apply()).toMatchObject({ complete: true, restored: ids.length });
  expect(tasks()).toHaveLength(ids.length);
  for (const task of tasks()) {
    const id = task.title.slice(5);
    expect(ids).toContain(id);
    expect(task.status).toBe(id === 'scheduler' ? 'archived' : 'active');
    expect(task.working_dir).toBe(to);
    expect(await fs.readFile(task.sdk_session_id, 'utf8')).toContain('remember-' + id);
    expect(
      target.db
        .prepare('SELECT content FROM messages WHERE session_id=? AND role=?')
        .get(task.id, 'assistant'),
    ).toEqual({ content: JSON.stringify('assistant-' + id) });
  }
  expect(target.db.prepare('SELECT DISTINCT source FROM sessions').all()).toEqual([
    { source: 'shared' },
  ]);
  expect(target.db.prepare('SELECT * FROM bot_session_links').all()).toEqual([]);
  expect(source.db.prepare('SELECT * FROM bot_session_links').all()).toHaveLength(2);
  expect(await (await prepare()).apply()).toMatchObject({
    complete: true,
    restored: 0,
    unchanged: ids.length,
  });
  expect(tasks()).toHaveLength(ids.length);
});

it('remaps nested project sessions and refuses external or unverified subdirectories', async () => {
  const { source, target, prepare, tasks, to, from } = await directPair();
  const dir = path.join(from, 'src', '子项目');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'test'), 'one');
  await source.add('nested', dir);
  await source.add('external', source.root);
  source.db.prepare("UPDATE sessions SET project_dir=?, source='plugin'").run(from);
  const { file, scratch, bundle, apply } = await prepare();
  expect(bundle.groups).toHaveLength(1);
  const member = bundle.groups[0].members[0];
  expect(member).toMatchObject({ id: 'nested', subdir: 'src/子项目' });
  for (const subdir of ['../other', '.git', 'src/test', 'src/子项目/test', '/src']) {
    const temp = await fs.mkdtemp(path.join(scratch, 'invalid-'));
    await expect(
      readProjectOffer(from, file, temp, async (_, dest) =>
        fs.writeFile(
          dest,
          JSON.stringify({
            ...bundle,
            groups: [{ ...bundle.groups[0], members: [{ ...member, subdir }] }],
          }),
        ),
      ),
    ).rejects.toThrow('MIGRATION_INVALID_MANIFEST');
  }
  expect(await apply()).toMatchObject({ complete: false, restored: 1, omitted: { plugin: 1 } });
  expect(tasks()[0].working_dir).toBe(path.join(to, 'src', '子项目'));
  expect(target.db.prepare('SELECT project_dir FROM sessions').get()).toEqual({ project_dir: to });
  expect(await (await prepare()).apply()).toMatchObject({ unchanged: 1, restored: 0 });
});

it('blocks project history replay while a restorable input is queued', async () => {
  const { source, prepare, tasks } = await directPair(false, true, undefined, true);
  await source.add('waiting');
  const payload = JSON.stringify([{
    clientId: 'queued-input',
    text: 'pending',
    persistedContent: 'pending',
    chatMessage: {},
    createOpts: { agentKind: 'pi' },
  }]);
  source.db.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?)').run('waiting', payload);
  expect(await (await prepare()).apply()).toMatchObject({
    complete: false,
    sessions: 1,
    restored: 0,
    omitted: { exportFailed: 1 },
  });
  expect(tasks()).toEqual([]);
  expect(source.db.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get('waiting'))
    .toEqual({ payload });
});

it('keeps queued, remote, system and orphan sessions out of the approved copy', async () => {
  const { source, prepare, tasks } = await directPair();
  for (const id of ['queued', 'remote', 'system', 'orphan', 'other', 'deleted', 'leadRemote'])
    await source.add(id);
  source.db.exec(`
    UPDATE sessions SET source='plugin' WHERE id='queued';
    INSERT INTO agent_input_queue_snapshots VALUES ('queued','[{}]');
    UPDATE sessions SET agent_device_id='elsewhere' WHERE id='remote';
    UPDATE sessions SET orca_remote_lead='elsewhere' WHERE id='leadRemote';
    UPDATE sessions SET source='review' WHERE id='system';
    UPDATE sessions SET orca_role='worker' WHERE id='orphan';
    UPDATE sessions SET workspace_kind='dialogue' WHERE id='other';
    UPDATE sessions SET status='deleted' WHERE id='deleted';
  `);
  expect(await (await prepare()).apply()).toMatchObject({
    complete: false,
    restored: 0,
    sessions: 4,
    workers: 1,
    omitted: { plugin: 1, remote: 1, other: 1, worker: 1, exportFailed: 1 },
  });
  expect(tasks()).toEqual([]);
});

it('counts the whole project for a legacy receiver without sending restricted tasks or silently losing a worker', async () => {
  const { source, from, prepare, tasks } = await directPair(false, false);
  for (const id of [
    'one',
    'shared',
    'plugin',
    'feishu',
    'scheduler',
    'linked',
    'remote',
    'orphan',
    'lost',
    'gone',
  ])
    await source.add(id);
  await source.add('outside', source.root);
  source.db.exec(`
    UPDATE sessions SET source=id WHERE id IN ('plugin','feishu','scheduler','shared');
    UPDATE sessions SET status='deleted' WHERE id='gone';
    UPDATE sessions SET agent_device_id='elsewhere' WHERE id='remote';
    UPDATE sessions SET orca_role='worker' WHERE id='orphan';
    INSERT INTO bot_session_links VALUES ('linked');
  `);
  source.db
    .prepare('UPDATE sessions SET project_dir=?, working_dir=? WHERE id=?')
    .run(from, from + '/sub', 'plugin');
  await fs.unlink(path.join(source.root, 'lost.jsonl'));
  const plan = await prepare();
  const omitted = {
    plugin: 1,
    feishu: 1,
    scheduler: 1,
    companion: 1,
    remote: 1,
    worker: 1,
    exportFailed: 1,
  };
  expect(plan.bundle.groups.map((g) => g.members[0].id)).toEqual(['one', 'shared']);
  expect(await plan.preview()).toMatchObject({ sessions: 8, workers: 1, omitted, complete: false });
  expect(await plan.apply()).toMatchObject({
    sessions: 8,
    workers: 1,
    restored: 2,
    omitted,
    complete: false,
  });
  expect(await (await prepare()).apply()).toMatchObject({
    restored: 0,
    unchanged: 2,
    omitted,
    complete: false,
  });
  expect(tasks()).toHaveLength(2);
});

it('cannot report success when every task is excluded or the source lacks a verified inventory', async () => {
  const { source, prepare } = await directPair(false, false);
  await source.add('bound');
  source.db.exec("UPDATE sessions SET source='bot'");
  const plan = await prepare();
  expect(await plan.apply()).toMatchObject({
    complete: false,
    sessions: 1,
    omitted: { companion: 1 },
  });
  const legacy = await prepare();
  delete legacy.bundle.inventory;
  expect(await legacy.apply()).toMatchObject({ complete: false, inventoryUnknown: true });
});

it('never extends a same-id task that became bound on the receiver', async () => {
  const { source, target, prepare, tasks } = await directPair();
  await source.add('one');
  expect(await (await prepare()).apply()).toMatchObject({ complete: true });
  target.db.exec('INSERT INTO bot_session_links SELECT id FROM sessions');
  await extend(source);
  expect(await (await prepare()).apply()).toMatchObject({
    complete: false,
    conflicts: ['one'],
    restored: 0,
  });
  expect(tasks()).toHaveLength(1);
  expect(target.db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(2);
});

it('rejects a manifest claiming a missing session or worker was packed', async () => {
  const { from, prepare } = await directPair();
  const { bundle, file, scratch } = await prepare();
  for (const inventory of [
    { sessions: 1, workers: 0, omitted: {} },
    { sessions: 0, workers: 1, omitted: {} },
    { sessions: 0, workers: 0, omitted: { plugin: -1 } },
  ]) {
    const dir = await fs.mkdtemp(path.join(scratch, 'invalid-'));
    await expect(
      readProjectOffer(from, file, dir, async (_, dest) =>
        fs.writeFile(dest, JSON.stringify({ ...bundle, inventory })),
      ),
    ).rejects.toThrow('MIGRATION_INVALID_MANIFEST');
  }
});

it('discloses branches without a checkout, tags and stash entries for a legacy receiver', async () => {
  const { from, prepare } = await directPair(false, false);
  await git(from, 'init', '-b', 'main');
  await fs.writeFile(path.join(from, 'draft'), 'v1');
  await git(from, 'add', 'draft');
  const identity = ['-c', 'user.email=test@localhost', '-c', 'user.name=test'];
  await git(from, ...identity, 'commit', '-m', 'base');
  await git(from, 'branch', 'unpublished');
  await git(from, 'tag', 'v1');
  await fs.writeFile(path.join(from, 'draft'), 'v2');
  await git(from, ...identity, 'stash', 'push', '-m', 'local edit');
  const plan = await prepare();
  const skipped = ['refs/heads/unpublished', 'refs/stash', 'refs/tags/v1'];
  expect(await plan.preview()).toMatchObject({ skipped });
  expect(await plan.apply()).toMatchObject({ complete: false, skipped });
  expect(await git(from, 'show', 'stash@{0}:draft')).toBe('v2');
});

it('limits a move to one verified source, peer, account and confirmation, including a fresh Git check', async () => {
  const { from, source, input } = await directPair();
  await git(from, 'init', '-b', 'main');
  await fs.writeFile(path.join(from, 'draft'), 'base');
  await git(from, 'add', 'draft');
  await git(
    from,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@localhost',
    'commit',
    '-m',
    'initial',
  );
  await git(from, 'tag', 'before');
  const snapshot = await stageProject(
    [from],
    await fs.mkdtemp(path.join(input.scratchParent, 'transfer-')),
    {
      db: source.scope.dbClient,
      memory: source.memory,
      check: source.scope.assertStillValid,
      projectHistory: true,
      exportShare: source.exportSessionShare,
      group: async () => [],
    },
  );
  const moves = createProjectMoves();
  const grant = async () => {
    const token = await moves.issue(
      snapshot,
      'receiver',
      source,
      path.dirname(source.root),
      input.scratchParent,
    );
    expect(token).toBeTruthy();
    return token!;
  };
  const local = {
    check: source.scope.assertStillValid,
    confirm: vi.fn(async (_root: string) => true),
    idle: vi.fn(async () => true),
    trash: vi.fn(async (_root: string) => {}),
  };
  const token = await grant();
  expect(await moves.finish(token, 'unrelated', source, local)).toBe('unknown');
  expect(await moves.finish(token, 'receiver', {}, local)).toBe('unknown');
  expect(await moves.finish(token, 'receiver', source, local)).toBe('unknown');
  expect(await moves.confirm(token, 'unrelated', source, local)).toBeUndefined();
  expect(await moves.confirm(token, 'receiver', {}, local)).toBeUndefined();
  expect(local.confirm).not.toHaveBeenCalled();
  local.confirm.mockResolvedValueOnce(false);
  expect(await moves.confirm(token, 'receiver', source, local)).toBeUndefined();
  expect(await moves.finish(token, 'receiver', source, local)).toBe('unknown');
  local.idle.mockResolvedValueOnce(false);
  expect(await moves.confirm(await grant(), 'receiver', source, local)).toBeUndefined();
  expect(local.confirm).toHaveBeenCalledTimes(1);
  const preview = await grant();
  const commit = await moves.confirm(preview, 'receiver', source, local);
  expect(commit).toBeTruthy();
  expect(commit).not.toBe(preview);
  expect(await moves.confirm(preview, 'receiver', source, local)).toBeUndefined();
  expect(await moves.finish(commit!, 'other', source, local)).toBe('unknown');
  expect(await moves.finish(commit!, 'receiver', {}, local)).toBe('unknown');
  expect(local.trash).not.toHaveBeenCalled();
  expect(await moves.finish(commit!, 'receiver', source, local)).toBe('trashed');
  expect(await moves.finish(commit!, 'receiver', source, local)).toBe('unknown');
  expect(local.trash).toHaveBeenCalledExactlyOnceWith(from);
  local.confirm.mockImplementationOnce(async () => {
    await git(from, 'tag', 'after');
    return true;
  });
  const edited = await moves.confirm(await grant(), 'receiver', source, local);
  expect(await moves.finish(edited!, 'receiver', source, local)).toBe('kept');
  expect(local.trash).toHaveBeenCalledTimes(1);
  expect(await fs.readFile(path.join(from, 'draft'), 'utf8')).toBe('base');
});

it('rejects missing inventory, multi-worktree copies and file edits during move confirmation', async () => {
  const { from, source, input } = await directPair();
  await fs.writeFile(path.join(from, 'draft'), 'base');
  const snapshot = await stageProject(
    [from],
    await fs.mkdtemp(path.join(input.scratchParent, 'transfer-')),
    {
      db: source.scope.dbClient,
      memory: source.memory,
      check: source.scope.assertStillValid,
      projectHistory: true,
      exportShare: source.exportSessionShare,
      group: async () => [],
    },
  );
  const moves = createProjectMoves();
  const issue = (data: typeof snapshot) =>
    moves.issue(data, 'receiver', source, path.dirname(source.root), input.scratchParent);
  expect(await issue({ ...snapshot, inventory: undefined })).toBeUndefined();
  expect(
    await issue({ ...snapshot, trees: [...snapshot.trees, ...snapshot.trees] }),
  ).toBeUndefined();
  expect(await issue({ ...snapshot, skipped: ['test'] })).toBeUndefined();
  expect(
    await moves.issue(snapshot, 'receiver', source, source.root, input.scratchParent),
  ).toBeUndefined();
  const token = await issue(snapshot);
  const local = {
    check: source.scope.assertStillValid,
    idle: async () => true,
    trash: vi.fn(async () => {}),
    confirm: async () => {
      await fs.writeFile(path.join(from, 'draft'), 'edited');
      return true;
    },
  };
  const commit = await moves.confirm(token!, 'receiver', source, local);
  expect(await moves.finish(commit!, 'receiver', source, local)).toBe('kept');
  expect(local.trash).not.toHaveBeenCalled();
});

it('restores unpublished branches, annotated and lightweight tags and the entire stash stack exactly once', async () => {
  const { from, to, prepare } = await directPair();
  const identity = ['-c', 'user.email=test@localhost', '-c', 'user.name=test'];
  await git(from, 'init', '-b', 'main');
  await fs.writeFile(path.join(from, 'draft'), 'base');
  await git(from, 'add', 'draft');
  await git(from, ...identity, 'commit', '-m', 'first');
  await git(from, 'switch', '-c', 'feature/本地');
  await fs.writeFile(path.join(from, 'draft'), 'unpublished');
  await git(from, ...identity, 'commit', '-am', 'next');
  await git(from, ...identity, 'tag', '-a', 'v1', '-m', 'annotated');
  await git(from, 'tag', 'simple');
  await git(from, 'switch', 'main');
  for (const label of ['old', 'new']) {
    await fs.writeFile(path.join(from, 'draft'), label);
    await fs.writeFile(path.join(from, 'untracked'), label);
    await git(from, ...identity, 'stash', 'push', '-u', '-m', label);
  }
  const refs = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname) %(objectname)');
  const stashes = (dir: string) => git(dir, 'stash', 'list', '--format=%H %gs');
  const before = await refs(from);
  const stack = await stashes(from);
  const plan = await prepare();
  expect(await plan.preview()).toMatchObject({ skipped: [], conflicts: [] });
  await expect(fs.stat(to)).rejects.toThrow();
  const { report, verify } = await plan.audited();
  expect(report).toMatchObject({ complete: true });
  expect(await verify()).toBe(true);
  expect(report.gitHistory).toEqual({ branches: 1, tags: 2, stash: 2, missing: 0 });
  expect(await refs(to)).toBe(before);
  expect(await stashes(to)).toBe(stack);
  expect(await git(to, 'show', 'feature/本地:draft')).toBe('unpublished');
  expect(await git(to, 'show', 'stash@{1}^3:untracked')).toBe('old');
  expect(await git(to, 'show', 'stash@{0}:draft')).toBe('new');
  await git(to, 'tag', '-d', 'simple');
  expect(await verify()).toBe(false);
  expect(report).toMatchObject({ complete: false, verification: 'changed', gitHistory: { missing: 1 } });
  expect(await (await prepare()).apply()).toMatchObject({ complete: true });
  expect(await refs(to)).toBe(before);
  expect(await stashes(to)).toBe(stack);
  expect(await refs(from)).toBe(before);
  expect(await stashes(from)).toBe(stack);
  await git(to, 'tag', '-f', 'simple', 'main');
  const changed = await prepare();
  expect(await changed.preview()).toMatchObject({ conflicts: ['refs/tags/simple'] });
  expect(await changed.apply()).toMatchObject({ complete: false, conflicts: ['refs/tags/simple'] });
  expect(await git(to, 'rev-parse', 'simple')).toBe(await git(to, 'rev-parse', 'main'));
});

it('merges new stash entries above local ones while keeping divergent branches and rejecting unsafe refs', async () => {
  const { from, to, prepare } = await directPair();
  const identity = ['-c', 'user.email=test@localhost', '-c', 'user.name=test'];
  await git(from, 'init', '-b', 'main');
  await fs.writeFile(path.join(from, 'draft'), 'base');
  await git(from, 'add', 'draft');
  await git(from, ...identity, 'commit', '-m', 'base');
  expect(await (await prepare()).apply()).toMatchObject({ complete: true });
  for (const dir of [from, to]) {
    await git(dir, 'switch', '-c', 'topic');
    await fs.writeFile(path.join(dir, 'draft'), dir === from ? 'remote commit' : 'local commit');
    await git(dir, ...identity, 'commit', '-am', 'change');
    await git(dir, 'switch', 'main');
    await fs.writeFile(path.join(dir, 'draft'), dir === from ? 'incoming stash' : 'local stash');
    await git(dir, ...identity, 'stash', 'push', '-m', dir === from ? 'incoming' : 'existing');
  }
  await git(from, 'branch', 'additional', 'topic');
  const { file, scratch, bundle, preview, apply } = await prepare();
  const history = bundle.history!;
  for (const name of [
    'refs/remotes/origin/topic',
    'refs/heads/../bad',
    'refs/stash',
    'refs/heads/x\ny',
  ]) {
    const dir = await fs.mkdtemp(path.join(scratch, 'invalid-'));
    await expect(
      readProjectOffer(from, file, dir, async (_, dest) =>
        fs.writeFile(
          dest,
          JSON.stringify({
            ...bundle,
            history: { ...history, refs: [{ ...history.refs[0], name }] },
          }),
        ),
      ),
    ).rejects.toThrow('MIGRATION_INVALID_MANIFEST');
  }
  expect(await preview()).toMatchObject({ conflicts: ['refs/heads/topic'] });
  expect(await git(to, 'stash', 'list', '--format=%gs')).toBe('On main: existing\n');
  expect(await apply()).toMatchObject({ complete: false, conflicts: ['refs/heads/topic'] });
  expect(await git(to, 'show', 'topic:draft')).toBe('local commit');
  expect(await git(to, 'show', 'additional:draft')).toBe('remote commit');
  expect(await git(to, 'show', 'stash@{0}:draft')).toBe('incoming stash');
  expect(await git(to, 'show', 'stash@{1}:draft')).toBe('local stash');
  expect(await (await prepare()).apply()).toMatchObject({
    complete: false,
    conflicts: ['refs/heads/topic'],
  });
  expect(await git(to, 'stash', 'list', '--format=%gs')).toBe(
    'On main: incoming\nOn main: existing\n',
  );
  expect(await git(to, 'status', '--porcelain')).toBe('');
});

it('recovers a project without a first commit, including its draft and branch', async () => {
  const { from, to, prepare } = await directPair();
  await git(from, 'init', '-b', 'draft');
  await fs.writeFile(path.join(from, 'draft'), 'local');
  expect(await (await prepare()).apply()).toMatchObject({ complete: true, added: 1 });
  expect(await git(to, 'symbolic-ref', '--short', 'HEAD')).toBe('draft\n');
  expect(await fs.readFile(path.join(to, 'draft'), 'utf8')).toBe('local');
  expect(await (await prepare()).apply()).toMatchObject({ complete: true, added: 0 });
});

it('rejects corrupt direct payloads and symbolic destination replacement', async () => {
  const { from, to, prepare, files } = await directPair();
  await fs.writeFile(path.join(from, 'a'), 'original');
  const plan = await prepare();
  const file = plan.bundle.trees[0].archive;
  if ('ref' in file) files.set(file.ref, Buffer.from('corrupt'));
  await expect(plan.apply()).rejects.toThrow('integrity');
  await fs.symlink(from, to, process.platform === 'win32' ? 'junction' : 'dir');
  await expect((await prepare()).apply()).rejects.toThrow('MIGRATION_INVALID_MANIFEST');
});

it('restores two Git worktrees independently and merges clean divergent histories into a third copy', async () => {
  const { from, to, prepare, source } = await directPair();
  await git(from, 'init', '-b', 'main');
  const commit = async (dir: string, name: string) => {
    await fs.writeFile(path.join(dir, name), name);
    await git(dir, 'add', name);
    await git(dir, '-c', 'user.email=test@localhost', '-c', 'user.name=test', 'commit', '-m', name);
  };
  await commit(from, 'base');
  const second = path.join(source.root, 'feature');
  await git(from, 'worktree', 'add', '-b', 'feature', second);
  await fs.writeFile(path.join(second, 'scratch'), 'uncommitted');
  const plan = await prepare();
  expect(await plan.apply()).toMatchObject({ complete: true, worktrees: 1 });
  const sibling = (await fs.readdir(path.dirname(to))).find((name) =>
    name.startsWith(path.basename(to) + '-worktree-'),
  );
  expect(await fs.readFile(path.join(path.dirname(to), sibling!, 'scratch'), 'utf8')).toBe(
    'uncommitted',
  );
  await commit(from, 'source');
  await commit(to, 'local');
  const next = await prepare();
  expect((await next.preview()).repositoryConflict).toBe(true);
  const merged = await next.apply('merge');
  expect(merged.complete).toBe(true);
  expect(await fs.readFile(path.join(merged.destination, 'source'), 'utf8')).toBe('source');
  expect(await fs.readFile(path.join(merged.destination, 'local'), 'utf8')).toBe('local');
  await expect(fs.stat(path.join(to, 'source'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('extends the existing direct copy only when both the Pi transcript and message prefix match', async () => {
  const { source, prepare, tasks, target } = await directPair();
  await source.add('one');
  expect((await (await prepare()).apply()).complete).toBe(true);
  const id = tasks()[0].id;
  await extend(source);
  expect(await (await prepare()).apply()).toMatchObject({ complete: true, restored: 1 });
  expect(tasks().map((task) => task.id)).toEqual([id]);
  expect(target.db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(3);
  expect((await (await prepare()).apply()).unchanged).toBe(1);
});

it('refuses divergent native history even when the message database still matches', async () => {
  const { source, prepare, tasks, target } = await directPair();
  await source.add('one');
  expect((await (await prepare()).apply()).complete).toBe(true);
  const before = tasks()[0];
  await fs.appendFile(before.sdk_session_id, '{}\n');
  await extend(source);
  expect((await (await prepare()).apply()).complete).toBe(false);
  expect(tasks()).toEqual([before]);
  expect(target.db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(2);
});

it('restores the Orca graph with both Pi histories and verifies a content-addressed attachment', async () => {
  const { source, target, prepare, tasks } = await directPair();
  await source.add('lead');
  await source.add('worker');
  source.db.exec(`
    UPDATE sessions SET orca_role=id;
    INSERT INTO orca_teams VALUES('team','lead','active',NULL,1,1);
    INSERT INTO orca_workers VALUES('member','team','worker','idle','helper',NULL,'developer',0,NULL,1,1);`);
  const data = Buffer.from('managed image fixture');
  const hash = createHash('sha256').update(data).digest('hex');
  const relative = path.join('cindy-media', 'blobs', hash.slice(0, 2), hash + '.png');
  await fs.mkdir(path.dirname(path.join(source.root, relative)), { recursive: true });
  await fs.writeFile(path.join(source.root, relative), data);
  source.db
    .prepare("UPDATE messages SET content=? WHERE session_id='worker' AND role='user'")
    .run(JSON.stringify([{ type: 'image', url: 'cindy-media://blobs/' + hash + '.png' }]));
  const plan = await prepare();
  expect(await plan.preview()).toMatchObject({ sessions: 1, workers: 1, skipped: [] });
  const { report, verify } = await plan.audited();
  expect(report).toMatchObject({ complete: true, restored: 1, workers: 1 });
  expect(await verify()).toBe(true);
  expect(report).toMatchObject({ verification: 'verified', checkedSessions: 1, matchedWorkers: 1 });
  expect(tasks()).toHaveLength(2);
  expect(await fs.readFile(path.join(target.root, relative))).toEqual(data);
  expect(
    target.db
      .prepare(
        'SELECT count(*) FROM orca_workers w JOIN orca_teams t ON w.team_id=t.id JOIN sessions s ON s.id=w.session_id',
      )
      .pluck()
      .get(),
  ).toBe(1);
  expect((await (await prepare()).apply()).unchanged).toBe(1);
  expect(tasks()).toHaveLength(2);
  await fs.unlink(path.join(target.root, relative));
  expect(await verify()).toBe(false);
  expect(report).toMatchObject({ complete: false, verification: 'changed', checkedSessions: 0 });
  expect(await (await prepare()).apply()).toMatchObject({
    complete: false,
    unchanged: 0,
    skipped: ['lead'],
  });
  await fs.writeFile(path.join(target.root, relative), data);
  target.db.exec('DELETE FROM orca_workers');
  expect(await (await prepare()).apply()).toMatchObject({
    complete: false,
    unchanged: 0,
    conflicts: ['lead'],
  });
  expect(tasks()).toHaveLength(2);
});

it('recognizes a manually copied Pi task with a different local identifier in the device flow', async () => {
  const { source, target, prepare, to, tasks } = await directPair();
  await source.add('one');
  await fs.mkdir(to);
  await target.add('one', to);
  target.db.exec(`
    INSERT INTO sessions (id,title,working_dir,workspace_kind,model,status,agent_kind,source,sdk_session_id)
      SELECT 'manual',title,working_dir,workspace_kind,model,status,agent_kind,source,sdk_session_id FROM sessions;
    UPDATE messages SET session_id='manual';
    DELETE FROM sessions WHERE id='one';`);
  expect(await (await prepare()).apply()).toMatchObject({
    complete: true,
    unchanged: 1,
    restored: 0,
  });
  expect(tasks().map((item) => item.id)).toEqual(['manual']);
});

it('keeps both directories untouched when the previewed target is replaced before apply', async () => {
  const { from, to, prepare, receiver } = await directPair();
  await fs.writeFile(path.join(from, 'app'), 'source');
  await fs.mkdir(to);
  const { bundle, scratch } = await prepare();
  const pins = new Map<string, string>();
  await reconcileProject(bundle, to, receiver, undefined, pins);
  await fs.rename(to, to + '-original');
  await fs.mkdir(to);
  await expect(
    reconcileProject(bundle, to, receiver, { scratch, resolution: 'keep' }, pins),
  ).rejects.toThrow('MIGRATION_DIRECTORY_CHANGED');
  expect(await fs.readdir(to)).toEqual([]);
  expect(await fs.readdir(to + '-original')).toEqual([]);
});

it('reports a missing model and resumes safely after it is configured', async () => {
  const { source, prepare, receiver, tasks } = await directPair();
  await source.add('one');
  const models = receiver.models;
  receiver.models = async () => ({});
  expect(await (await prepare()).apply()).toMatchObject({
    complete: false,
    modelRequired: true,
    skipped: ['one'],
  });
  expect(tasks()).toHaveLength(0);
  receiver.models = models;
  expect((await (await prepare()).apply()).complete).toBe(true);
  expect(tasks()).toHaveLength(1);
});

it('creates missing parents only on apply, then verifies the nested project and its context', async () => {
  const { prepare, source, from, target, receiver } = await directPair();
  await source.add('one');
  await (await source.memory.getStore(from)).write(note);
  await fs.writeFile(path.join(from, 'app'), 'test-data');
  const { bundle, scratch } = await prepare();
  const parent = path.join(target.root, '自有项目与经营');
  const dir = path.join(parent, '02_开发项目', '示例');
  const pins = new Map<string, string>();
  await expect(reconcileProject(bundle, dir, receiver, undefined, pins)).resolves.toMatchObject({
    missing: 1,
    sessions: 1,
    memory: 1,
  });
  await expect(fs.stat(parent)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(
    reconcileProject(bundle, dir, receiver, { scratch, resolution: 'keep' }, pins),
  ).resolves.toMatchObject({ complete: true, restored: 1 });
  expect(await fs.readFile(path.join(dir, 'app'), 'utf8')).toBe('test-data');
  expect((await (await target.memory.getStore(dir)).list())[0].body).toBe(note.body);
});

it('binds the transfer to the approving computer and releases used and unused attachments', async () => {
  const { prepare, source, from, target, to, take, inbox, inboxDir, tasks } =
    await directPair(true);
  await source.add('one');
  await (await source.memory.getStore(from)).write(note);
  await fs.writeFile(path.join(from, 'app'), 'app');
  const first = await prepare();
  await expect(
    take('other')(first.bundle.trees[0].archive, path.join(first.scratch, 'wrong')),
  ).rejects.toThrow('FILE_PEER_DENIED');
  expect(await first.preview()).toMatchObject({ sessions: 1, memory: 1, missing: 1 });
  expect(await first.apply()).toMatchObject({ complete: true, restored: 1 });
  expect(await fs.readdir(inboxDir)).toEqual([]);
  expect((await (await target.memory.getStore(to)).list())[0].body).toBe(note.body);
  expect(await fs.readFile(path.join(to, 'app'), 'utf8')).toBe('app');
  const retry = await prepare();
  expect(await retry.apply()).toMatchObject({ complete: true, unchanged: 1, restored: 0 });
  expect(tasks()).toHaveLength(1);
  await releaseProjectFiles(inbox, 'source', retry.bundle, () => true);
  expect(await fs.readdir(inboxDir)).toEqual([]);
});

it('resolves Pi relative reads in an existing destination project even when the source has the same file', async () => {
  const { source, from, to, prepare, tasks } = await directPair();
  await source.add('pi');
  await fs.mkdir(to);
  await fs.writeFile(path.join(from, 'marker.txt'), 'source');
  await fs.writeFile(path.join(to, 'marker.txt'), 'target');
  const report = await (await prepare()).apply();
  expect(report).toMatchObject({ restored: 1, complete: false, conflicts: ['marker.txt'] });
  const [task] = tasks();
  const header = JSON.parse((await fs.readFile(task.sdk_session_id, 'utf8')).split('\n')[0]);
  expect(header.cwd).toBe(to);
  expect(await fs.readFile(path.resolve(header.cwd, 'marker.txt'), 'utf8')).toBe('target');
  expect(await fs.readFile(path.join(from, 'marker.txt'), 'utf8')).toBe('source');
});

it('refuses a modified manifest before creating a project or importing history', async () => {
  const { source, from, to, prepare, tasks, inboxDir } = await directPair(true, true, 'corrupt');
  await source.add('one');
  await fs.writeFile(path.join(from, 'app'), 'example');
  await expect(prepare()).rejects.toThrow('MIGRATION_INVALID_FILE');
  await expect(fs.stat(to)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(tasks()).toHaveLength(0);
  await expect.poll(() => fs.readdir(inboxDir)).toEqual([]);
});

it.each([false, true])('restores ignored configuration, Git history, a session and project memory (pull %s)', async (pull) => {
  const { source, target, from, to, prepare, tasks } = await directPair(true, true, pull ? 'clean' : undefined);
  await git(from, 'init', '-b', 'main');
  const fake = 'CINDY_QA_ONLY=simulated-value\n';
  await fs.writeFile(path.join(from, '.gitignore'), '.env\n');
  await fs.writeFile(path.join(from, '中文 文件'), 'initial');
  await git(from, 'add', '.');
  const identity = ['-c', 'user.name=QA', '-c', 'user.email=qa@localhost'];
  await git(from, ...identity, 'commit', '-m', 'initial');
  await git(from, 'branch', 'qa-feature');
  await git(from, 'tag', 'qa-v1');
  await fs.writeFile(path.join(from, '中文 文件'), 'saved change');
  await git(from, ...identity, 'stash', 'push', '-m', 'qa');
  await fs.writeFile(path.join(from, '.env'), fake, { mode: 0o600 });
  await source.add('qa-session');
  await (await source.memory.getStore(from)).write(note);
  const plan = await prepare();
  expect(await plan.preview()).toMatchObject({ sessions: 1, memory: 1 });
  expect(await plan.apply()).toMatchObject({ complete: true, restored: 1 });
  expect(await fs.readFile(path.join(to, '.env'), 'utf8')).toBe(fake);
  expect(await git(to, 'show-ref')).toEqual(await git(from, 'show-ref'));
  expect(await git(to, 'show', 'stash:中文 文件')).toContain('saved change');
  expect((await (await target.memory.getStore(to)).list())[0].body).toBe(note.body);
  expect(await (await prepare()).apply()).toMatchObject({ complete: true, unchanged: 1, restored: 0 });
  expect(tasks()).toHaveLength(1);
});
